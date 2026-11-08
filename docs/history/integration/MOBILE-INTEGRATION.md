# Мобильное приложение: что нужно для запуска и соединения с backend

Документ составлен по фактическим файлам архива и по реально выполненным командам.

## 1. Фактическое состояние `mobile/`

| Что | Есть | Комментарий |
|---|---|---|
| Маршруты Expo Router `app/` | да, 10 файлов | вкладки, монета, портфель, конвертер, оповещения (`navigation-1-13.md`) |
| Исходники `src/` | да, 121 файл | экраны и логика этапов 1–13 |
| Логические тесты `src/**/__tests__` | да, 3 файла | портфель, оповещения, конвертер |
| `.env.example` | да | `EXPO_PUBLIC_VELTRIX_API_URL` |
| `package.json` | **нет** | без него нельзя установить зависимости и запустить Expo |
| `app.json` / `app.config.*` | **нет** | имя, scheme для Expo Router, плагины |
| `tsconfig.json` | **нет** | проверка типов с настоящими типами React Native невозможна |
| `babel.config.js`, `metro.config.js` | нет | в новых шаблонах Expo не обязательны |
| lock-файл | нет | |
| Картинки (`assets/`) | нет и не требуются | код не ссылается ни на один файл ресурсов |

Неразрешённых относительных импортов в `mobile/` нет. Это проверено скриптом по всем 131 файлам и TypeScript на упрощённых заглушках.

## 2. Что реально запускалось, а что нет

| Проверка | Результат | Как запустить |
|---|---|---|
| Логические тесты этапов 9–11 (портфель, оповещения, конвертер) | 63 из 63 прошли | `cd backend && npm run test:mobile` |
| Клиент этапа 13 (`demoApiClient`, `quoteStream`, `format`, `config`) против настоящего backend | 11 из 11 прошли | входит в `cd backend && npm test` |
| Типы клиента этапа 13 | без ошибок | `cd backend && npm run typecheck` |
| Весь `mobile/` в TypeScript с упрощёнными заглушками React Native | ошибок импортов и пропсов нет | разовая проверка, заглушки не являются типами RN |
| Сборка и запуск Expo на устройстве или эмуляторе | **не выполнялись** | нет `package.json`/`app.json`, установка пакетов здесь закрыта |

Как устроен `npm run test:mobile`: тесты запускаются в обычном Node через `tools/mobile-tests/`.
- **Заглушки.** `react-native`, `expo-notifications` и AsyncStorage подменены маленькими модулями. Заглушка уведомлений повторяет контракт `__state`, описанный в `etap11-INTEGRATION.md`.
- **Тест конвертера.** Он написан под Jest, поэтому идёт через минимальную совместимую прослойку `jest-globals.mjs`: `describe`, `it`, `beforeEach`, `afterAll` и 7 используемых матчеров. Это не настоящий Jest.
- **Проверка прослойки.** Её строгость проверена файлом `shim-selfcheck.mjs`: из 12 проверок 10 заведомо неверных падают, 2 верные проходят. Команда: `node --import ./tools/mobile-tests/jest-globals.mjs --test tools/mobile-tests/shim-selfcheck.mjs`.

## 3. Зависимости, которые требует код

Список выведен из импортов, а не придуман.

| Пакет | Где используется |
|---|---|
| `expo`, `react`, `react-native` | всё приложение |
| `expo-router` | `app/` (Tabs, Stack, `useRouter`, `useLocalSearchParams`) |
| `react-native-safe-area-context` | `src/components/Screen.tsx` (и нужен Expo Router) |
| `@expo/vector-icons` | иконки вкладок, звезда, кнопка «назад» |
| `expo-status-bar` | `app/_layout.tsx` |
| `@react-native-async-storage/async-storage` | избранное, портфель, оповещения, демо-токен |
| `expo-notifications` | оповещения (этап 11) |

Минимальная версия по коду — **Expo SDK 53**. Причины:
- в `notificationService.ts` используются поля `shouldShowBanner` и `shouldShowList` (их появление в SDK 53 указано в `etap11-INTEGRATION.md`);
- `useSyncExternalStore` в `FavoritesProvider` требует React 18 или новее;
- переменные `EXPO_PUBLIC_*` требуют SDK 49 или новее.

Точные версии пакетов должна подобрать сама Expo (`npx expo install`). Вручную их не прописывайте.

## 4. Как создать недостающую конфигурацию

Эти шаги не выполнялись в этой среде.

```bash
npx create-expo-app@latest veltrix-app --template blank-typescript
cd veltrix-app
npx expo install expo-router react-native-safe-area-context react-native-screens expo-linking expo-constants expo-status-bar
npx expo install @react-native-async-storage/async-storage expo-notifications @expo/vector-icons
```

Затем:
1. Скопируйте `mobile/app`, `mobile/src`, `mobile/.env.example` в созданный проект, заменив его `app/`.
2. В `package.json` проекта: `"main": "expo-router/entry"`.
3. В `app.json`: `"scheme": "veltrix"`, `"userInterfaceStyle": "dark"`, `"plugins": ["expo-router", "expo-notifications"]`.
4. `tsconfig.json`: `{ "extends": "expo/tsconfig.base", "compilerOptions": { "strict": true } }`.
5. `npx tsc --noEmit` — первая проверка типов с настоящими типами React Native. Её результат ещё неизвестен.
6. `npx expo start --clear`.

## 5. Соединение с backend этапа 13

**Адрес.** `mobile/.env`: `EXPO_PUBLIC_VELTRIX_API_URL=http://IP-компьютера:8080`. Это не секрет, но и ключи сюда класть нельзя: значения `EXPO_PUBLIC_*` попадают в сборку.

**Авторизация.**
1. Приложение вызывает `POST /v1/demo/session` и получает подписанный токен своего демо-счёта.
2. Токен хранится в AsyncStorage (`veltrix:demo-token:v1`) и отправляется как `Authorization: Bearer <token>`.
3. Секрет сервера в приложение не попадает.
4. Если сервер не принимает токен (например, после смены секрета), клиент сам создаёт новый демо-счёт.

**Контракты.** `mobile/src/demoTrading/api-types.ts` — точная копия `backend/src/contracts/api-types.ts`; тест `backend/tests/contracts.test.ts` падает, если копии расходятся. Полное описание — `backend/docs/API.md`; тест `backend/tests/docs-consistency.test.ts` сверяет его с кодом.

| Возможность backend | Используется экраном «Торговля» |
|---|---|
| `GET /v1/config` | да: комиссия, шаг и минимум количества |
| `POST /v1/demo/session` | да: при первом запуске |
| `GET /v1/demo/account` | да: баланс |
| `POST /v1/demo/orders` | да: покупка и продажа, повтор с тем же `clientOrderId` при обрыве сети |
| `GET /v1/demo/orders` | да: последние заявки |
| WebSocket `/ws`, канал `quote` | да: живая котировка, статус LIVE и блокировка сделки при устаревших данных |
| `GET /v1/market/quote`, `GET /v1/market/orderbook`, `GET /v1/demo/trades`, WS-канал `orderbook` | есть в клиенте или API, на экране пока не используются |

**Сеть на телефоне.** Собранные приложения iOS и Android не пускают на `http://`, поэтому для них backend ставится за HTTPS. Expo Go при разработке обычно пускает, но это стоит проверить на своём устройстве.

## 6. Чего не хватает из предыдущих этапов

Для запуска на устройстве нужны файлы, которых нет ни в одном присланном архиве:
- `package.json` мобильного проекта, если он был на этапах 1–12; иначе его создают по разделу 4;
- `app.json` или `app.config.*`;
- `tsconfig.json`;
- если на прежних этапах были иконка, splash-экран или шрифты — эти ресурсы. Сейчас код на них не ссылается.

Без этих файлов работа над независимыми модулями (backend, клиент этапа 13, логика этапов 9–11) не блокируется: она проверяется командами из раздела 2.

## 7. Модули AI Assistant и AI Support

Модули AI Assistant и AI Support в этом проекте не дублируются. API этапа 13 не требует от них специальных интерфейсов. Если им понадобятся рыночные данные или демо-счёт, они могут использовать те же публичные контракты (`backend/docs/API.md`): котировка (`GET /v1/market/quote`), статус рынка (`GET /v1/market/status`) и демо-счёт через режим `shared-secret`.
