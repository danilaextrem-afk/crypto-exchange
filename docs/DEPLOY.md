# VeltriX — развёртывание сайта и сервера

Один сервер отдаёт сразу:
- сайт;
- API `/v1/*`;
- поток котировок `/ws`.

Android-приложение подключается к тому же адресу. Аккаунты, демо-счета и база данных у сайта и приложения общие.

## Что нужно
- Хостинг, где запускается Docker-образ (или Node.js 22) и есть **https**. Без https браузер не сохранит защищённую cookie сессии, а приложение для Android не примет адрес.
- Постоянный диск для файла базы `/data/veltrix.db`. Без него аккаунты и демо-счета пропадут при перезапуске.
- Сервер должен быть в стране, откуда Bybit отдаёт публичные данные. **Проверено:** с адресов в США REST API Bybit отвечает `403 … configured to block access from your country`, а WebSocket при этом работает. Поэтому перед арендой проверьте кандидата одной командой — раздел «Проверка Bybit на будущем сервере».

Платные сервисы VeltriX не подключает сам. Выбор хостинга и тарифа — решение владельца.

## Где взять готовые файлы
Каждая сборка ветки `veltrix` прогоняет тесты и проверки развёртывания и выкладывает:

| Что | Где |
|---|---|
| Docker-образ (сервер и сайт) | `ghcr.io/danilaextrem-afk/veltrix:latest` — закрытый пакет GitHub. Для `docker pull` нужен вход `docker login ghcr.io` с токеном GitHub (право `read:packages`). Тот же образ лежит файлом `VeltriX-docker-image.tar.gz` в релизе: `docker load < VeltriX-docker-image.tar.gz` |
| Сайт отдельно | `VeltriX-web.zip` в релизе: распакуйте в папку и укажите её в `WEB_DIST_DIR` |
| Android | `VeltriX.apk` (установка), `VeltriX.aab` (Google Play) в релизе |

## Скачать закрытый образ на чистый сервер (GHCR)
1. На GitHub: Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token. Отметьте только `read:packages`, срок — например 90 дней. Токен показывается один раз.
2. На сервере:
   ```bash
   echo "<токен>" | docker login ghcr.io -u danilaextrem-afk --password-stdin
   docker pull ghcr.io/danilaextrem-afk/veltrix:latest
   docker logout ghcr.io        # токен больше не нужен на сервере
   ```
   Обновление: `docker pull` снова, затем `docker rm -f veltrix` и тот же `docker run`. Данные остаются в `/srv/veltrix`.
3. Без токена: файл `VeltriX-docker-image.tar.gz` из релиза можно скачать в браузере (вы вошли в GitHub), скопировать на сервер и выполнить `docker load < VeltriX-docker-image.tar.gz` — получится образ `veltrix:latest`.

### Можно ли сделать образ публичным
Технически безопасно: каждая сборка проверяет, что в образе нет `.env`, ключей и строк, похожих на секреты, а сервер работает не от root. Все секреты передаются только при запуске.

Но публичный образ раскрывает **весь код сервера и сайта** (скомпилированный JavaScript). Вы просили держать проект закрытым, поэтому образ оставлен приватным. Сделать его публичным можете только вы: GitHub → ваш профиль → Packages → `veltrix` → Package settings → Change visibility. Обратно сделать приватным можно, но копии, которые уже скачали, останутся у тех, кто скачал.

## Проверка Bybit на будущем сервере (до покупки или переезда)
```bash
docker run --rm ghcr.io/danilaextrem-afk/veltrix:latest node --disable-warning=ExperimentalWarning dist/ops/live-check.js
```
Проверяются:
- поток Bybit WebSocket по всем парам;
- правила пар (instruments-info);
- свечи (kline), статистика 24 ч (tickers), лента сделок (recent-trade);
- CoinGecko.

Итог `PASS: live public data is flowing` означает, что все функции терминала будут работать на живых данных. Если REST отвечает `FAIL … HTTP 403`, это блокировка страны: свечи, статистика 24 ч и лента будут недоступны, хотя котировки и сделки работают. Выбирайте другой регион.

## Вариант 1 — Docker (любой VPS или платформа с Docker)

```bash
docker load < VeltriX-docker-image.tar.gz          # или: docker pull ghcr.io/danilaextrem-afk/veltrix:latest
docker run -d --name veltrix --restart unless-stopped -p 8080:8080 \
  -v /srv/veltrix:/data -e TRUST_PROXY=true veltrix:latest
```
Папка `/srv/veltrix` должна принадлежать пользователю с uid 1000: `sudo chown 1000:1000 /srv/veltrix`.

- Перед контейнером нужен https: Caddy, nginx с Let's Encrypt или https самой платформы.
- `TRUST_PROXY=true` ставится **только** за таким прокси. Без прокси ограничители частоты видели бы поддельные адреса.
- Проверка: `https://ваш-адрес/health` → `{"ok":true,...}`, `https://ваш-адрес/` → главная страница сайта.

## Вариант 2 — без Docker (Node.js 22)

```bash
cd mobile && npm ci && npx expo export --platform web --output-dir ../site
cd ../backend && npm ci && npm run build
NODE_ENV=production WEB_DIST_DIR=../site DATABASE_PATH=/var/lib/veltrix/veltrix.db \
  EMAIL_VERIFICATION=off HOST=0.0.0.0 PORT=8080 TRUST_PROXY=true npm start
```

## Резервные копии базы
Копия делается **на ходу**, без остановки сервера. Это целостный снимок SQLite: после копирования она проверяется (`integrity_check`, таблица версий, число пользователей и заявок). Копия, не прошедшая проверку, удаляется. Хранятся последние N копий, файлы доступны только владельцу.

```bash
# в Docker
docker exec veltrix node --disable-warning=ExperimentalWarning dist/ops/backup-cli.js --out /data/backups --keep 14
# без Docker
DATABASE_PATH=/var/lib/veltrix/veltrix.db npm run backup --prefix backend -- --out /var/backups/veltrix --keep 14
# проверить любую копию
docker exec veltrix node --disable-warning=ExperimentalWarning dist/ops/backup-cli.js --verify /data/backups/veltrix-20261108-120000.db
```

**По расписанию — автоматически.** Образ сам делает проверенную копию каждые 24 часа и хранит последние 14 (`BACKUP_INTERVAL_HOURS=24`, `BACKUP_DIR=/data/backups`, `BACKUP_KEEP=14`; изменить — через `-e` при запуске). Первая копия — через 24 часа после запуска; сразу можно сделать командой выше. Успех и ошибка пишутся в журнал: `docker logs veltrix | grep backup`. Если нужен cron вне контейнера — `15 3 * * * docker exec veltrix node --disable-warning=ExperimentalWarning dist/ops/backup-cli.js --out /data/backups --keep 14`.

Копии на том же диске не спасут от потери диска: копируйте папку `backups` в другое место (другой сервер, облачное хранилище).

**Восстановление:**
1. До замены файла проверьте отдельную неизменяемую копию командой `npm run backup --prefix backend -- --verify /srv/veltrix/backups/veltrix-…db` или её эквивалентом на собранном CLI. Для независимого Spot добавьте флаг `--require-spot`; требуются код выхода 0 и поле `"spotSchema":"ok"`. Проверка читает файл без миграций, запуска приложения или записи в него. Она требует самодостаточный SQLite-файл без WAL/журнальных файлов и сверяет обязательную структуру Spot с миграциями данного билда, но не гарантирует сверку остатков. При ошибке не подменяйте текущую базу.
2. Остановите контейнер. Сохраните текущую базу и её журнальные файлы отдельно для отката.
3. Скопируйте проверенную копию на место базы: `cp /srv/veltrix/backups/veltrix-…db /srv/veltrix/veltrix.db`.
4. Удалите оставшиеся `veltrix.db-wal` и `veltrix.db-shm`, если они есть.
5. Запустите контейнер. До приёма операций завершите сверку и проверьте состояние заявок на стенде.

Проверка — отдельный обязательный ручной шаг для Spot: команда `cp` сама не проверяет файл и не защищает от обхода этого шага. Используйте доверенный источник резервной копии и не меняйте проверенный файл между проверкой и копированием. Чтобы заранее проверить восстановление, сначала разверните эту копию на отдельном стенде без реальных средств.

Сессии, аккаунты, демо-счета и заявки возвращаются в состояние на момент копии. Это проверяется при каждой сборке на GitHub.

## Подключить ИИ (AI Assistant и AI Support)
Сервер поддерживает Claude (`AI_PROVIDER=anthropic`) и любые OpenAI-совместимые API (`AI_PROVIDER=openai_compatible`). Ключ хранится **только** в переменных окружения сервера: в APK и в браузер он не попадает, приложение и сайт обращаются к ИИ через сервер VeltriX.

Бесплатного варианта без регистрации сейчас нет: GitHub Models закрыт 30 июля 2026 года. Бесплатные тарифы с аккаунтом и ключом, без банковской карты (по сравнению OpenRouter, обновлено в сентябре 2026; лимиты меняются — сверяйтесь с сайтом провайдера):

| Провайдер | Настройки VeltriX | Бесплатно |
|---|---|---|
| Groq | `AI_BASE_URL=https://api.groq.com/openai/v1`, `AI_MODEL=llama-3.3-70b-versatile` | около 1000 запросов в день, 30 в минуту |
| OpenRouter | `AI_BASE_URL=https://openrouter.ai/api/v1`, `AI_MODEL=<модель с суффиксом :free>` | около 50 запросов в день |
| Свой сервер с Ollama | `AI_BASE_URL=http://127.0.0.1:11434/v1`, `AI_MODEL=<модель>`, ключ не нужен | бесплатно, нужна мощная машина |

Бесплатных лимитов хватает на проверку и небольшое число пользователей. Платный тариф подключается только с вашего согласия. Включение на сервере: `-e AI_PROVIDER=openai_compatible -e AI_BASE_URL=… -e AI_MODEL=… -e AI_API_KEY=…` при `docker run`.

**Живые тесты ИИ при каждой сборке.** Добавьте ключ в секрет репозитория `VELTRIX_AI_API_KEY`: GitHub → репозиторий → Settings → Secrets and variables → Actions → New repository secret. Для OpenRouter ещё нужны переменные `VELTRIX_AI_BASE_URL` и `VELTRIX_AI_MODEL`; для Groq они уже заданы по умолчанию. Пока секрета нет, живые тесты помечаются как **пропущенные**, а не пройденные.

Обращения к оператору из AI Support доставляются на `SUPPORT_WEBHOOK_URL` (например, ваш сервис заявок). Без этой переменной создание обращений выключено, и приложение показывает справку и адрес `SUPPORT_EMAIL`.

## Секреты
Секреты передаются **только** переменными окружения на сервере. В образ, сайт и APK они не попадают — это проверяется при каждой сборке.

| Переменная | Зачем |
|---|---|
| `ANTHROPIC_API_KEY` или ключ другого AI-провайдера (см. `.env.example`) | AI-ассистент. Без ключа ассистент честно пишет «не подключён» |
| `EMAIL_PROVIDER=resend` и `RESEND_API_KEY` | письма с кодом подтверждения. После этого можно включить `EMAIL_VERIFICATION=required` |
| `OPS_TOKEN` | служебный отчёт для оператора |

Все остальные настройки описаны в `backend/.env.example`.

## Android-приложение
- APK берётся из релиза репозитория.
- При первом запуске приложение просит адрес сервера: `https://ваш-адрес`.
- Чтобы адрес был вшит заранее, задайте переменную репозитория `VELTRIX_API_URL` (Settings → Secrets and variables → Actions → Variables) и запустите сборку.

## Чего здесь нет намеренно
- Реальных денег, депозитов, выводов и ключей кошельков. Вся торговля — демо.
- Подписи APK постоянным ключом. Без секретов `VELTRIX_KEYSTORE_*` в репозитории APK подписан тестовым ключом Expo.
