# VeltriX — сборка мобильных приложений

Expo SDK 54, React Native 0.81, `com.veltrix.app`, версия 1.0.0. Нативные папки не хранятся в репозитории: они генерируются `expo prebuild`.

## Android — собирается в CI

`.github/workflows/veltrix-android.yml` (по push и вручную):

1. `verify` — типы, тесты сервера и логики приложения.
2. `android` — `expo prebuild` → Gradle `assembleRelease bundleRelease` для `arm64-v8a` и `x86_64` → артефакты **VeltriX-apk** и **VeltriX-aab** (хранятся 14 дней в GitHub Actions).
3. `smoke` — APK ставится на эмулятор Android, приложение запускается, проверяется, что процесс `com.veltrix.app` не падает (при падении в лог выводится стек).

`.github/workflows/veltrix-android-e2e.yml` — полный сценарий Maestro на эмуляторе по всем экранам.

**Подпись.** Если заданы секреты `VELTRIX_KEYSTORE_BASE64` и `VELTRIX_KEYSTORE_PASSWORD`, сборка подписывается release-ключом; иначе — отладочным ключом (подходит для установки вручную, **не для Google Play**).

Хранение данных на устройстве: токен сеанса — `expo-secure-store` (Android Keystore). Блокировка приложения — `expo-local-authentication` (отпечаток / лицо / код устройства).

## iOS / iPadOS — настроено, НЕ собрано

Что сделано в `mobile/app.json` и проверено генерацией нативного проекта (`expo prebuild --platform ios` на Linux):

- `supportsTablet: true`, `requireFullScreen: true` — iPad поддерживается; раскладка выбирается по ширине окна, на iPad используется планшетная/настольная вёрстка (проверена на сайте при 820×1180 и шире);
- `NSFaceIDUsageDescription` — строка для Face ID;
- **Privacy Manifest** (`PrivacyInfo.xcprivacy`): отслеживания нет; собираемые данные — почта, идентификатор пользователя, обращения в поддержку, пользовательский контент — только для работы приложения; причины использования API (UserDefaults, время файлов, место на диске, время загрузки системы);
- `ITSAppUsesNonExemptEncryption: false` — используется только стандартное шифрование ОС (HTTPS);
- токен — в Keychain через `expo-secure-store`.

**Что не сделано и почему:**

| Шаг | Статус | Что нужно |
|---|---|---|
| Сборка для симулятора iOS | workflow `veltrix-ios-simulator.yml` **добавлен, не запускался** | macOS-раннер. В приватном репозитории минуты macOS считаются ×10: один запуск ≈ 250 из 2000 бесплатных минут в месяц. Запуск — вручную во вкладке Actions по решению владельца |
| IPA для устройств / TestFlight / App Store | **BLOCKED** | платный аккаунт Apple Developer (сертификаты, профили), macOS с Xcode. Бюджет 0 ₽ — не выполнялось |
| Проверка на iPhone / iPad | не выполнялась | устройство или симулятор |

IPA **не создавался** и в поставку не входит.

## Метаданные магазинов (черновик)

- Название: VeltriX — DEMO-терминал. Подзаголовок: «Учебная торговля без риска».
- Категория: Finance / Education. Возраст: 17+ (симуляция торговли) — уточнить.
- Описание обязано говорить, что торговля учебная, на виртуальные средства, без вывода; не обещать доход.
- Политика конфиденциальности: `docs/legal/drafts/PRIVACY-POLICY-DRAFT.md` — **не утверждена юристом**, перед публикацией нужна действующая версия по URL.
- App Privacy (App Store Connect): заполнить по Privacy Manifest выше.
