# VeltriX 1.0 — мобильное приложение

React Native 0.81 + Expo SDK 54 + expo-router 6 + TypeScript (strict). Тёмная дизайн-система Future Finance.

Приложение работает только вместе с сервером VeltriX (`../backend`). Рыночные данные, демо-торговля, аккаунт, уведомления и AI идут через него. Ключей в приложении нет.

## Запуск

```bash
npm ci                      # точные версии из package-lock.json (SDK 54)
cp .env.example .env        # адрес сервера: EXPO_PUBLIC_VELTRIX_API_URL
npx expo start              # Expo Go, эмулятор Android или симулятор iOS
```

Сервер для пробы без интернета: `cd ../backend && HOST=0.0.0.0 npm run dev:fake`. В `.env` укажите `http://IP-компьютера:8080`. Для сборок EAS нужен адрес `https://` (см. [../docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md#33-сборка-установочных-файлов-eas)).

Для установки пользователем адрес встраивается в сборку. Android preview использует отдельный пакет
`com.veltrix.app.staging`. Превью и релиз можно установить одновременно. Сайт отправляет запросы на тот
же HTTPS-адрес, с которого открыт, поэтому сайт и API развёртываются вместе.

## Команды

| Команда | Что делает |
|---|---|
| `npm start` | `expo start` |
| `npm run typecheck` | `tsc --noEmit` с настоящими типами React Native |
| `npm run lint` | `expo lint` (ESLint с правилами Expo и react-hooks, конфигурация — `eslint.config.js`; у `useRemote` проверяется список зависимостей) |
| `npm run doctor` | `expo-doctor` |
| `npm run export` | `expo export` — проверка, что JavaScript-сборка собирается |

Логические тесты (портфель, оповещения, конвертер) и тесты слоя API запускаются из `../backend`: `npm run test:mobile` и `npm test`.

## Экраны

| Маршрут | Экран |
|---|---|
| `(auth)/welcome`, `login`, `register` | приветствие, вход, регистрация |
| `(tabs)/index` | Главная: демо-счёт, обзор рынка, быстрые действия, избранное |
| `(tabs)/markets` | Рынок: категории, фильтры, сортировка, поиск |
| `(tabs)/trade` | Торговля (DEMO): пары, живая котировка, заявка, последние заявки |
| `(tabs)/portfolio` | Портфель: «Демо-счёт» и «Мои активы» |
| `(tabs)/profile` | Профиль и разделы |
| `coin/[id]` | Актив: цена, график, статистика, «Торговать · DEMO», оповещение |
| `orderbook/[symbol]` | Стакан: уровни VeltriX и Bybit |
| `history` | История заявок и движений средств |
| `converter`, `price-alerts`, `favorites` | конвертер, ценовые оповещения, избранное |
| `notifications` | центр уведомлений |
| `assistant`, `support` | AI Assistant; поддержка: справка, AI Support, обращения |
| `settings` | настройки, смена пароля, о приложении |

## Устройство

| Папка `src` | Что внутри |
|---|---|
| `api/` | `client.ts` — все запросы к серверу; `marketStream.ts` — WebSocket котировок и стакана; `marketData.ts` — свежесть данных CoinGecko; `config.ts` — адрес сервера; `contracts.ts` — типы API (копия серверных, совпадение проверяется тестом) |
| `auth/` | вход, сессия (SecureStore), конфигурация сервера, настройки |
| `theme/`, `ui/`, `components/` | токены дизайн-системы, общие элементы, базовые компоненты |
| `trading/` | торговля, стакан, история, демо-портфель, форматирование чисел |
| `notifications/`, `account/`, `ai/` | уведомления, профиль и настройки, AI и поддержка |
| `screens/`, `dashboard/`, `portfolio/`, `priceAlerts/`, `features/converter/`, `hooks/`, `providers/`, `services/` | модули этапов 4–12, переведённые на общие токены и сервер |

Числа на всех экранах — в одном формате: `$60 000,00`, `60 060,51 USDT`. Денежные значения от сервера — строки-десятичные, их не пересчитывают через float.

## Проверено

5 ноября 2026: `npx tsc --noEmit` — 0 ошибок, `npx expo lint` — 0 замечаний, `npx expo-doctor` — 16 из 18 (2 проверки требуют api.expo.dev), `npx expo export --platform android --platform ios` — бандлы Hermes собраны. Нативные APK и IPA и запуск на устройстве — не проверялись (см. `docs/PHASE-2-REPORT.md`).
