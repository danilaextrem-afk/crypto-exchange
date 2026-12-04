# VeltriX

Мобильное крипто-приложение с живыми рыночными данными и **демо-торговлей на виртуальные средства**. В состав входят приложение на React Native + Expo + TypeScript и собственный сервер на Node.js + TypeScript.

> **Только DEMO.** Сделки исполняются по настоящим стаканам Bybit, но на виртуальные средства. Реальных ордеров, вывода и пополнения нет. От биржи сервер читает только публичные данные, ключи бирж не используются.

## Что внутри

| Папка | Содержимое |
|---|---|
| `mobile/` | приложение: Expo SDK 54, expo-router, дизайн-система Future Finance |
| `backend/` | сервер: аккаунты, рынок (Bybit, CoinGecko), демо-торговля, портфель, уведомления, оповещения, AI-шлюз, поддержка. SQLite, без runtime-зависимостей |
| `docs/` | документация (ниже) и `docs/history/` — материалы этапов 1–13 |
| `tools/` | проверки без установки React Native: типы, логические тесты, сквозной сценарий в браузере, ESLint |

## Быстрый старт

Нужен **Node.js 22.13+**.

**1. Сервер без интернета, на синтетических данных** — чтобы посмотреть приложение:

```bash
cd backend
npm install
HOST=0.0.0.0 npm run dev:fake
```

**2. Сервер с настоящими данными Bybit и CoinGecko:**

```bash
cd backend
cp .env.example .env     # ключи не обязательны
npm run smoke:live       # проверка доступа к источникам
npm run dev
```

**3. Приложение:**

```bash
cd mobile
npm install
npx expo install --fix
echo "EXPO_PUBLIC_VELTRIX_API_URL=http://IP-компьютера:8080" > .env
npx expo start
```

Откройте приложение в Expo Go по QR-коду: телефон и компьютер должны быть в одной Wi-Fi сети. Сборка установочных файлов и выпуск — в [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

**4. AI Assistant и AI Support** (по желанию). В `backend/.env`:

```
AI_PROVIDER=anthropic          # или openai_compatible
AI_API_KEY=<ключ провайдера>   # только на сервере
AI_MODEL=claude-haiku-5-5      # модель провайдера
```

Затем `npm run test:ai-live` — проверка настоящими запросами — и перезапуск сервера. Другие варианты, в том числе своя модель на сервере без ключа, — в [docs/integration/AI-CONTRACT.md](docs/integration/AI-CONTRACT.md#2-как-включить-настоящего-провайдера).

## Проверки

```bash
cd backend && npm run verify          # типы, тесты сервера и логики приложения, сборка
cd mobile && npx tsc --noEmit && npx expo lint && npx expo export   # типы и ESLint с настоящим React Native, production-бандлы
cd backend && npm run test:ai-live    # настоящий AI-провайдер из .env (без ключа — только проверка доступа)
node tools/web-preview/build.mjs && node tools/web-preview/e2e.mjs   # сквозной сценарий в браузере (нужен Playwright)
ESLINT_PATH=/путь/к/node_modules/eslint node tools/lint/run.mjs      # ESLint без сети
```

Результаты последнего запуска — в [docs/TEST-RESULTS.md](docs/TEST-RESULTS.md).

## Статус финального выпуска

Ветка `veltrix-final-release`. Что проверено, что только реализовано и что заблокировано — в [docs/final/FINAL-STATUS.md](docs/final/FINAL-STATUS.md). Коротко:

- Сервер, DEMO-торговля, учёт с двойной записью и сверкой, 2FA, админка — проверены тестами (результаты — [docs/final/TEST-REPORT.md](docs/final/TEST-REPORT.md)).
- Android APK и AAB собираются в GitHub Actions, приложение проходит сценарий по всем экранам на эмуляторе.
- iOS/iPadOS: настройки и Privacy Manifest готовы, **IPA не собран** (нужны macOS и платный аккаунт Apple Developer).
- Не реализованы: сообщество, симулятор фьючерсов, раздел обучения, инструменты рисования.
- Юридические документы — проекты, **не утверждённые юристом**. Внешнего пентеста не было.

## Документация

| Документ | О чём |
|---|---|
| [docs/final/FINAL-STATUS.md](docs/final/FINAL-STATUS.md) | **итог финального выпуска**: статус каждого пункта |
| [docs/final/RELEASE-NOTES.md](docs/final/RELEASE-NOTES.md), [CHANGELOG.md](CHANGELOG.md) | что нового |
| [docs/final/ARCHITECTURE.md](docs/final/ARCHITECTURE.md), [docs/final/DATABASE.md](docs/final/DATABASE.md) | устройство системы и базы |
| [docs/final/TEST-REPORT.md](docs/final/TEST-REPORT.md), [docs/final/PERFORMANCE-REPORT.md](docs/final/PERFORMANCE-REPORT.md) | проверки и нагрузка |
| [docs/final/DEPLOYMENT.md](docs/final/DEPLOYMENT.md), [docs/final/MOBILE-BUILD.md](docs/final/MOBILE-BUILD.md) | развёртывание и сборка приложений |
| [docs/security/](docs/security/) | архитектура безопасности, модель угроз, аудит, уязвимости, инциденты, бэкапы, ключи, план Bug Bounty |
| [docs/legal/](docs/legal/) | юридическое исследование по 9 странам, матрица допустимого, проекты документов (не утверждены юристом) |
| [docs/STATUS-1.0.md](docs/STATUS-1.0.md) | критерии приёмки и статус каждого экрана |
| [docs/FEATURES.md](docs/FEATURES.md) | список функций |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | устройство системы, потоки данных, база, безопасность |
| [backend/docs/API.md](backend/docs/API.md) | HTTP и WebSocket API |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | сборка, развёртывание, резервные копии, выпуск приложения |
| [docs/LIMITATIONS.md](docs/LIMITATIONS.md) | ограничения версии 1.0 |
| [docs/TEST-RESULTS.md](docs/TEST-RESULTS.md) | результаты проверок |
| [docs/integration/AI-CONTRACT.md](docs/integration/AI-CONTRACT.md) | как включить настоящего AI-провайдера, устройство AI, контракт с командой AI |
| [docs/PHASE-2-REPORT.md](docs/PHASE-2-REPORT.md) | Phase 2: интеграция AI, мобильная сборка, аудит безопасности AI |
| [docs/PHASE-3-REPORT.md](docs/PHASE-3-REPORT.md) | Phase 3: подготовка к настоящему AI, подтверждение почты, мониторинг и стоимость, проверка мобильного релиза |
| [docs/PHASE-4-INITIAL-AUDIT.md](docs/PHASE-4-INITIAL-AUDIT.md) | Phase 4: входной аудит и объём работ |
| [docs/PHASE-4-IMPLEMENTATION-REPORT.md](docs/PHASE-4-IMPLEMENTATION-REPORT.md) | Phase 4: общие id активов, избранное на сервере, аналитика портфеля, сравнение, AI в экосистеме, доступность по Apple HIG |
| [docs/PHASE-4-TEST-REPORT.md](docs/PHASE-4-TEST-REPORT.md) | Phase 4: результаты проверок |
| [docs/PHASE-4-SECURITY-REPORT.md](docs/PHASE-4-SECURITY-REPORT.md) | Phase 4: безопасность |
| [docs/PHASE-4-ARCHITECTURE.md](docs/PHASE-4-ARCHITECTURE.md) | Phase 4: как связаны модули |
| [docs/PHASE-4-KNOWN-ISSUES.md](docs/PHASE-4-KNOWN-ISSUES.md) | Phase 4: известные ограничения |
| [docs/PHASE-4-NEXT-ROADMAP.md](docs/PHASE-4-NEXT-ROADMAP.md) | Что дальше |
| [docs/DESIGN-AUDIT-HIG.md](docs/DESIGN-AUDIT-HIG.md) | Аудит дизайна по Apple HIG и исправления |
| [docs/PHASE-5-M1-TRADING-TERMINAL.md](docs/PHASE-5-M1-TRADING-TERMINAL.md) | Phase 5 M1: свечной график и вспышка цены на экране «Торговля» |
| [docs/PHASE-5-REPORT.md](docs/PHASE-5-REPORT.md) | Phase 5 M2–M3: лимитные заявки, статистика 24 ч, лента сделок, масштаб графика; сборка Android |
| [docs/PHASE-6-WEBSITE.md](docs/PHASE-6-WEBSITE.md) | Phase 6: сайт биржи на общем сервере, cookie-сессии, адаптивная раскладка, проверка настоящей веб-сборки |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Развёртывание: Docker-образ сервер + сайт, https, секреты |
| [docs/PHASE-6-FINAL-REPORT.md](docs/PHASE-6-FINAL-REPORT.md) | Phase 6: итог — ссылки на артефакты, все проверки, Bybit, ИИ |
| [docs/REAL-AI-TEST-RESULTS.md](docs/REAL-AI-TEST-RESULTS.md) | Проверки AI: имитация и настоящий провайдер (настоящий — не выполнен, нет ключа) |
| [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) | Проверка безопасности Phase 3 и оставшиеся риски |
| [docs/MOBILE-RELEASE-REPORT.md](docs/MOBILE-RELEASE-REPORT.md) | Проверка мобильного релиза: что собрано и что нет |
| [docs/PLAN-1.0.md](docs/PLAN-1.0.md) | исходный план работ |
| [backend/README.md](backend/README.md), [mobile/README.md](mobile/README.md) | работа с каждой частью |

## Безопасность

- Секреты (ключ CoinGecko, ключ AI, адрес webhook поддержки) — только в переменных окружения сервера. В приложение они не попадают; `EXPO_PUBLIC_VELTRIX_API_URL` — не секрет.
- В проекте нет `.env`, ключей, баз данных и `node_modules`. Есть только `.env.example` без значений.
- Пароли хранятся как scrypt-хэши, токены сессий — как SHA-256. В логах нет паролей, токенов и почты.
