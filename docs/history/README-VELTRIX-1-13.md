# VeltriX — этапы 1–13

Единый архив проекта: мобильное приложение (этапы 1–12) и backend демо-торговли (этап 13), соединённые между собой.

## Что где

| Папка | Содержимое |
|---|---|
| `mobile/` | приложение React Native + Expo + TypeScript: экраны этапов 1–12, этап 13 в `mobile/src/demoTrading/` и вкладка «Торговля»; маршруты `app/` доведены до полного приложения (`navigation-1-13.md`) |
| `backend/` | этап 13: рыночные данные Bybit, спред VeltriX, демо-торговля, HTTP и WebSocket API |
| `docs/integration/` | инструкции по этапам 8–13; для этапа 13 — `etap13-INTEGRATION.md`, навигация всего приложения — `navigation-1-13.md` |
| `tools/mobile-tests/` | запуск логических тестов мобильной части в обычном Node (заглушки RN, Expo, AsyncStorage) |
| `archive-etapy-7-12/` | исходные пакеты этапов 7–12, как были |
| `README-VELTRIX-1-12.md`, `README.txt` | описания предыдущей сборки (без изменений) |

## Как запустить этап 13

Коротко (подробно, по шагам — в `docs/integration/etap13-INTEGRATION.md`):

1. На компьютере с Node.js 22.18+: `cd backend && npm install && HOST=0.0.0.0 npm run dev:fake`. Это пробный запуск без интернета, на синтетических ценах. Для настоящих цен Bybit: `cp .env.example .env`, заполнить секрет, затем `npm run smoke:bybit` и `npm run dev`.
2. В `mobile/.env` записать `EXPO_PUBLIC_VELTRIX_API_URL=http://IP-компьютера:8080`.
3. `npx expo start --clear`, открыть вкладку **«Торговля»**.

Все операции этапа 13 — **DEMO**: виртуальные средства, на биржу заявки не отправляются.

## Что проверено, а что нет

Итоги аудита и стабилизации, фактические команды и их результаты — в **`AUDIT-REPORT.md`**.

- **Проверка одной командой.** `cd backend && npm install && npm run verify`. Она выполняет проверку типов, тесты backend, логические тесты мобильной части и сборку.
- **Мобильное приложение на устройстве не собиралось.** В `mobile/` нет `package.json`, `app.json` и `tsconfig.json`. Что нужно для запуска — в `docs/integration/MOBILE-INTEGRATION.md`.
- **Подключение к настоящему Bybit** из среды разработки не проверялось. Первым шагом запустите `npm run smoke:bybit`.

Полный список ограничений — в `backend/docs/LIMITATIONS.md`.
