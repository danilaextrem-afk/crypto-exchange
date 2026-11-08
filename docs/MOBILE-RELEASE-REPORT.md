# VeltriX 1.0 — Phase 3: проверка мобильного релиза

6 ноября 2026 г.

## Главное

**Приложение не собрано в APK, AAB или IPA, и готовым к выпуску не объявляется.** Сборка через EAS была запущена и остановилась на первом шаге: нужен аккаунт Expo (`eas login` или `EXPO_TOKEN`), а сервисы Expo (`expo.dev`, `api.expo.dev`, `exp.host`) из этой среды недоступны. Локальная сборка Android тоже невозможна: недоступны `dl.google.com`, `maven.google.com`, `services.gradle.org`. Для iOS нужен macOS с Xcode.

Всё, что можно проверить без нативной сборки, проверено и описано ниже.

## Проверки

| Что | Как проверялось | Результат |
|---|---|---|
| Expo SDK 54 | `package.json`: expo ~54.0.0, React Native 0.81.5, React 19.1.0, expo-router ~6.0 | соответствует SDK 54 |
| Зависимости | `npx expo install --check` (без сети — по локальной карте `expo/bundledNativeModules.json`) | «Dependencies are up to date»; новые `expo-splash-screen` 31.0.13 и `expo-system-ui` 6.0.9 совпадают с картой SDK 54 |
| expo-doctor | `npx expo-doctor` | 16 из 18. 2 проверки требуют `exp.host` и React Native Directory — недоступны из среды (как в Phase 2) |
| TypeScript | `npx tsc --noEmit` | 0 ошибок |
| ESLint | `npx expo lint` | 0 замечаний. Общий линтер проекта (`tools/lint/run.mjs`, ESLint 9.39.5): 0 ошибок, 1 предупреждение — лишняя директива `eslint-disable` в `backend/src/api/http-api.ts`; на снимке кода Phase 2 эта же версия ESLint даёт то же предупреждение |
| Production JavaScript | `npx expo export --platform android --platform ios` | Hermes-байткод: Android 3,47 МБ, iOS 3,47 МБ. В бандле нет ключей и адресов AI-провайдера (поиск `x-api-key`, `api.anthropic.com`, `sk-ant` — 0) |
| Нативные настройки | `npx expo prebuild --no-install --clean` в отдельной копии проекта | успешно. Первый прогон нашёл: без `expo-system-ui` тёмная тема и цвет фона не применяются — пакет добавлен, предупреждения исчезли |
| Иконки | сгенерированы в `mobile/assets` (знак «V» лаймом на графите), подключены в `app.json` | prebuild создал `ic_launcher`, `ic_launcher_round`, `ic_launcher_foreground`, `ic_launcher_monochrome` (тематические иконки Android 13), иконку iOS |
| Заставка | плагин `expo-splash-screen`: знак 160 px на `#080A0A` | prebuild создал `splashscreen_logo`, цвет `splashscreen_background` = `#080A0A` |
| Иконка уведомлений | белый силуэт 96 px, `expo-notifications` → `icon` | prebuild создал `notification_icon` |
| Разрешения Android | `blockedPermissions` в `app.json` | в сгенерированном манифесте: `INTERNET`, `VIBRATE`; `RECORD_AUDIO`, `SYSTEM_ALERT_WINDOW`, `READ/WRITE_EXTERNAL_STORAGE` — удалены (`tools:node="remove"`), `allowBackup="false"`. `POST_NOTIFICATIONS` добавляет библиотека уведомлений при сборке Gradle — без сборки не проверено |
| Разрешения iOS | `app.json` | `ITSAppUsesNonExemptEncryption: false`, `UIUserInterfaceStyle: Dark`; запросов камеры, геопозиции и т. п. нет |
| Production-настройки и переменные окружения | `eas.json` | профили `preview` (APK) и `production` (AAB) используют окружения EAS. Заглушка `https://api.example.com` убрана: адрес сервера задаётся `eas env:create` (DEPLOYMENT.md, 3.3). Без него приложение показывает «Сервер не настроен» |
| Секреты в приложении | тест `The app holds no AI secrets` и поиск в бандле | ключей AI и почты в приложении нет |
| EAS Build | `npx eas-cli@16 build --platform android --profile preview --non-interactive` | **не собрано**: «An Expo user account is required to proceed» (нет аккаунта и `EXPO_TOKEN`), сервисы Expo заблокированы прокси среды |

## Поведение приложения (браузерный сценарий)

Сквозной сценарий `tools/web-preview/e2e.mjs` запускает **настоящий код приложения** в Chromium через упрощённую прослойку React Native против **настоящего сервера** (SQLite на диске, настоящий HTTP и WebSocket) с локальными имитациями Bybit, CoinGecko и AI. Это **симуляция**: она не заменяет проверку на устройстве (клавиатура, жесты, системные уведомления, производительность).

Результат 6 ноября 2026 г.: **25 из 25 шагов**, 0 ошибок страницы, 42 снимка экрана (`tools/web-preview/screens/`).

| Требование ТЗ | Шаг сценария | Результат |
|---|---|---|
| Регистрация | «registration creates an account with a demo balance» (с проверкой слабого пароля) | пройдено |
| Подтверждение почты | «e-mail verification: AI stays closed until the code from the e-mail is entered (wrong code first)» — код читается из локального ящика писем | пройдено |
| Вход | «sign out and sign in again» (неверный пароль, затем верный) | пройдено |
| Сохранение входа | «AI history survives an app restart»: перезагрузка страницы, открывается последний диалог; настройка «Скрывать суммы» сохраняется на сервере между входами | **частично**: шаг допускает повторный вход, если сеанс не сохранился, поэтому сохранение токена в браузерной прослойке им не доказано. На телефоне токен хранится в SecureStore — на устройстве не проверено |
| AI Assistant | «AI Assistant (LOCAL IMITATION)» — подсказки, индикатор, статьи, новый диалог, история | пройдено (имитация AI) |
| AI Support | «AI Support (LOCAL IMITATION)», «AI provider down» | пройдено (имитация AI) |
| История диалогов | лист «Диалоги», восстановление после перезапуска | пройдено |
| Повтор | «a lost answer is retried without a duplicate» | пройдено |
| Выход | «sign out and sign in again» | пройдено |
| Истечение сеанса | «session expiration»: все сеансы завершены на сервере с другого «устройства» → приложение показывает «Сеанс завершён» и экран входа → вход снова работает | пройдено |
| Сбой сети | «server restart»: сервер остановлен → «Нет связи», покупка заблокирована; «CoinGecko down» → цены помечены как сохранённая копия | пройдено |
| Перезапуск сервера | «server restart»: после запуска данные на месте (позиция в портфеле), котировки снова LIVE | пройдено |
| Навигация | вкладки, экраны актива, стакана, истории, конвертера, настроек, уведомлений | пройдено |
| Обработка ошибок | ошибка входа, неверный код, ответы из справки при сбое AI | пройдено |
| Размеры экранов | AI-разделы на 360×640 и 430×932 без горизонтального переполнения | пройдено |

## Не проверено

- Нативные сборки Android и iOS (см. «Главное»).
- Работа на устройствах: клавиатура в чатах и в поле кода (`oneTimeCode` на iOS, `one-time-code` на Android), жесты, прокрутка длинных ответов, системные уведомления, заставка и иконки на реальных экранах.
- Онлайн-проверки expo-doctor (схема `app.json`, React Native Directory).
- `POST_NOTIFICATIONS` в итоговом манифесте (добавляется при сборке Gradle).

## Что сделать для выпуска

1. Создать бесплатный аккаунт Expo, выполнить `eas login`, `eas init`, задать `EXPO_PUBLIC_VELTRIX_API_URL` в окружениях `preview` и `production` (DEPLOYMENT.md, 3.3).
2. `eas build --platform android --profile preview` — APK для проверки на телефонах. Только после успешной сборки и проверки на устройствах можно говорить о готовности Android.
3. Для iOS — `eas build --platform ios` (нужен аккаунт Apple Developer) и проверка на iPhone.
4. Пройти чек-лист DEPLOYMENT.md, раздел 4, на Android и iOS.
