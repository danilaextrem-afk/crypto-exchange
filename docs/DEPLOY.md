# VeltriX — развёртывание сайта и сервера

Один сервер отдаёт сразу:
- сайт;
- API `/v1/*`;
- поток котировок `/ws`.

Android-приложение подключается к тому же адресу. Аккаунты, демо-счета и база данных у сайта и приложения общие.

## Что нужно
- Хостинг, где запускается Docker-образ (или Node.js 22) и есть **https**. Без https браузер не сохранит защищённую cookie сессии, а приложение для Android не примет адрес.
- Постоянный диск для файла базы `/data/veltrix.db`. Без него аккаунты и демо-счета пропадут при перезапуске.
- Сервер должен быть в регионе, откуда Bybit отдаёт публичные данные: Bybit ограничивает доступ из части стран, в том числе из США.

Платные сервисы VeltriX не подключает сам. Выбор хостинга и тарифа — решение владельца.

## Где взять готовые файлы
Каждая сборка ветки `veltrix` прогоняет тесты и проверки развёртывания и выкладывает:

| Что | Где |
|---|---|
| Docker-образ (сервер и сайт) | `ghcr.io/danilaextrem-afk/veltrix:latest` — закрытый пакет GitHub. Для `docker pull` нужен вход `docker login ghcr.io` с токеном GitHub (право `read:packages`). Тот же образ лежит файлом `VeltriX-docker-image.tar.gz` в релизе: `docker load < VeltriX-docker-image.tar.gz` |
| Сайт отдельно | `VeltriX-web.zip` в релизе: распакуйте в папку и укажите её в `WEB_DIST_DIR` |
| Android | `VeltriX.apk` (установка), `VeltriX.aab` (Google Play) в релизе |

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

Ежедневно по расписанию (cron на сервере): `15 3 * * * docker exec veltrix node --disable-warning=ExperimentalWarning dist/ops/backup-cli.js --out /data/backups --keep 14`.

Копии на том же диске не спасут от потери диска: копируйте папку `backups` в другое место (другой сервер, облачное хранилище).

**Восстановление:**
1. Остановите контейнер.
2. Скопируйте копию на место базы: `cp /srv/veltrix/backups/veltrix-…db /srv/veltrix/veltrix.db`.
3. Удалите `veltrix.db-wal` и `veltrix.db-shm`, если они есть.
4. Запустите контейнер.

Сессии, аккаунты, демо-счета и заявки возвращаются в состояние на момент копии. Это проверяется при каждой сборке на GitHub.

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
