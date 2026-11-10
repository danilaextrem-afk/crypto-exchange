# VeltriX Phase 10 — развёртывание (production-стек)

Общее руководство по сборке приложения — `docs/DEPLOYMENT.md`; бесплатный вариант — `docs/FREE-LAUNCH.md` и `render.yaml`. Здесь — стек на одной машине с HTTPS и мониторингом. Только DEMO-режим.

## 1. Требования
Машина с Docker 24+ и Compose v2, домен, указывающий на неё, открытые порты 80/443.

## 2. Секреты (не коммитить!)
```bash
cat > .env.prod <<EOF2
VELTRIX_DOMAIN=veltrix.example.com
SERVER_SECRET=$(openssl rand -hex 32)
OPS_TOKEN=$(openssl rand -hex 32)
OPS_READONLY_TOKEN=$(openssl rand -hex 32)
INCIDENT_WEBHOOK_URL=
EOF2
chmod 600 .env.prod
```
`.env*` уже в `.gitignore` и `.dockerignore`. Сохраните значения в менеджере паролей: потеря `SERVER_SECRET` не ломает данные, но сбрасывает блокировки и коды.

## 3. Запуск
```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
docker compose -f docker-compose.prod.yml ps          # veltrix должен стать healthy
curl -fsS https://$VELTRIX_DOMAIN/health
```

## 4. Проверка после запуска
```bash
# из контейнера (снаружи /v1/ops/* закрыт Caddy):
docker compose -f docker-compose.prod.yml exec veltrix node -e "fetch('http://127.0.0.1:8080/v1/ops/integrity',{headers:{authorization:'Bearer '+process.env.OPS_READONLY_TOKEN}}).then(r=>r.json()).then(j=>console.log(JSON.stringify(j.data)))"
```
Ожидается `"ok":true`. Prometheus: `ssh -L 9090:localhost:9090 host`, затем `http://localhost:9090/alerts`.

## 5. Обновление
`git pull && docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build`. Миграции применяются сами при старте и версионированы; перед обновлением сделайте ручной бэкап (§6).

## 6. Бэкап и проверка восстановления
Автоматически каждые 6 ч (`BACKUP_INTERVAL_HOURS=6`, хранится 28 копий в томе `/data/backups`); каждая копия проверяется `integrity_check`.
Ручной бэкап и **репетиция восстановления** (раз в месяц):
```bash
docker compose -f docker-compose.prod.yml exec veltrix node --disable-warning=ExperimentalWarning -e "import('/app/backend/dist/ops/backup.js').then(async m=>console.log(await m.backupDatabase('/data/veltrix.db','/data/backups',28)))"
docker run --rm -v $(basename $PWD)_veltrix-data:/data veltrix:local ls -l /data/backups
```
Восстановление: остановить `veltrix`, подменить `/data/veltrix.db` нужной копией, удалить `/data/veltrix.db-wal` и `-shm`, запустить, проверить `/v1/ops/integrity`. Автотест `phase6-backup.test.ts` доказывает, что сервер на копии видит те же аккаунты, сеансы и ордера.

## 7. Откат
Вернуть предыдущий тег образа (`VELTRIX_TAG`) и, если миграция уже применилась, восстановить базу из бэкапа §6 (миграции вперёд-only).

## 8. Чего здесь нет
Автоматического развёртывания из CI (CI только проверяет), Alertmanager, централизованного хранилища логов, менеджера секретов, PostgreSQL — см. `INFRASTRUCTURE.md`.
