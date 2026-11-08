# VeltriX — этап 12: Home Dashboard

Самодостаточный модуль главного экрана. Он ничего не меняет в существующем проекте:
ни `App.tsx`, ни `package.json`, ни навигацию. Все файлы лежат в новой папке `src/dashboard/`.

## 1. Файлы в архиве

| Файл | Назначение |
|---|---|
| `src/dashboard/DashboardScreen.tsx` | Экран: заголовок VeltriX, показатели рынка, быстрые кнопки, избранное, популярные монеты, лидеры роста и падения, состояния загрузки/ошибки, pull-to-refresh |
| `src/dashboard/useDashboardData.ts` | Хук загрузки: 2 параллельных запроса, затем (если нужно) 1 запрос за избранным; кэш в памяти на 60 с; сохраняет старые данные при ошибке обновления |
| `src/dashboard/coingeckoDataSource.ts` | Источник данных по умолчанию (публичный CoinGecko API) и разбор ответов. Отсутствующие значения становятся `null`, не нулём |
| `src/dashboard/types.ts` | Типы `DashboardCoin`, `GlobalMarketStats`, `DashboardDataSource`, `DashboardErrorKind` |
| `src/dashboard/errors.ts` | `DashboardDataError` и русские сообщения об ошибках (нет сети, таймаут, лимит запросов, сервер, данные) |
| `src/dashboard/selectors.ts` | Популярные, лидеры роста/падения, привязка избранного к данным |
| `src/dashboard/format.ts` | Форматирование цен, крупных сумм (трлн/млрд/млн), процентов, времени. Не зависит от `Intl` |
| `src/dashboard/theme.ts` | Тёмная палитра, отступы и радиусы модуля |
| `src/dashboard/components/*` | `StatCard`, `CoinSection`, `CoinListRow`, `ChangePill`, `CoinAvatar`, `QuickActions`, `StatusBanner` |
| `src/dashboard/index.ts` | Публичные экспорты |

## 2. Зависимости

Новых пакетов нет: нужны только `react` и `react-native`, которые уже есть в Expo-проекте.
Используется свойство `gap` в стилях, поэтому нужен React Native 0.71+ (Expo SDK 48+).
Иконки быстрых кнопок сделаны эмодзи, чтобы не добавлять библиотеку иконок.

## 3. Подключение к навигации

Скопируйте папку `src/dashboard/` в проект (если у вас нет `src/`, положите её туда, где лежат исходники,
пути внутри модуля относительные).

Пример для Expo Router (`app/index.tsx` или `app/(tabs)/index.tsx`):

```tsx
import { useRouter } from 'expo-router';
import { DashboardScreen } from '../src/dashboard';

export default function HomeRoute() {
  const router = useRouter();
  return (
    <DashboardScreen
      onOpenCoin={(id) => router.push(`/coin/${id}` as never)}   // ваш реальный маршрут монеты
      onOpenMarket={() => router.push('/market' as never)}
      onOpenFavorites={() => router.push('/favorites' as never)}
      onOpenPortfolio={() => router.push('/portfolio' as never)}
      onOpenConverter={() => router.push('/converter' as never)}
      onOpenAlerts={() => router.push('/alerts' as never)}
    />
  );
}
```

Пути `/coin/...`, `/market` и остальные приведены как пример: подставьте реальные маршруты вашего проекта.
Для React Navigation вызовите `navigation.navigate('ВашЭкран', …)` в тех же колбэках.

## 4. Props

| Prop | Тип | Описание |
|---|---|---|
| `dataSource` | `DashboardDataSource` (необязательно) | Свой источник данных. Не передан — публичный CoinGecko API |
| `favoriteIds` | `readonly string[]` (необязательно) | CoinGecko id избранных монет (`'bitcoin'`). Не передан — блок избранного скрыт. `[]` — показывается подсказка «пока нет избранных» |
| `onOpenCoin` | `(coinId: string) => void` | Нажатие на монету |
| `onOpenMarket` / `onOpenFavorites` / `onOpenPortfolio` / `onOpenConverter` / `onOpenAlerts` | `() => void` | Быстрые кнопки. Колбэк не передан — кнопка отображается неактивной, навигация не выдумывается |
| `popularCount` | `number` (по умолчанию 8) | Сколько популярных монет показать |
| `moversCount` | `number` (по умолчанию 5) | Сколько лидеров роста и падения |
| `topInset` | `number` (необязательно) | Отступ под статус-бар. По умолчанию: Android — высота StatusBar, iOS — 0 (оберните экран в свой SafeArea или передайте значение) |

## 5. Подключение существующего CoinGecko-клиента

Если не хотите, чтобы дашборд ходил в API своим кодом, передайте адаптер к вашему сервису. Нужны 2 метода
(третий необязателен):

```ts
import type { DashboardDataSource } from '../src/dashboard';

export const dashboardSource: DashboardDataSource = {
  fetchTopCoins: (signal) => fetchMarkets({ perPage: 100, signal }),             // существующий метод топа монет
  fetchGlobalStats: (signal) => fetchGlobalStatsFromYourService(signal),         // нужен запрос /global, см. ниже
  fetchCoinsByIds: (ids, signal) => fetchCoinsByIds(ids, { signal }),            // необязательно: избранное вне топа
};
```

* Названия и сигнатуры методов вашего сервиса сверьте сами: модуль писался без доступа к вашему проекту.
* `DashboardCoin` совместим по структуре с моделью монеты из рыночного модуля (`id`, `symbol`, `name`, `imageUrl`,
  `priceUsd`, `change24hPercent`, `marketCapUsd`, `volume24hUsd`, `rank`). Если TypeScript выдаст несовпадение,
  приведите поля в адаптере.
* Глобальные показатели рынка берутся из `/global`. Если в вашем сервисе его нет, используйте
  `createCoinGeckoDataSource().fetchGlobalStats` вместе с вашими остальными методами:

```ts
import { createCoinGeckoDataSource } from '../src/dashboard';
const base = createCoinGeckoDataSource({ headers: { 'x-cg-demo-api-key': '<ваш ключ из конфигурации>' } });
// dashboardSource = { ...base, fetchTopCoins: …ваш метод… }
```

Ключ API в модуле не хранится: передавайте его из конфигурации приложения.

## 6. Какие данные откуда

* Капитализация, объём торгов, доминирование BTC, изменение капитализации за 24 ч: CoinGecko `/global`.
* Популярные монеты, лидеры роста и падения: CoinGecko `/coins/markets` (топ-100 по капитализации).
  **Лидеры считаются только среди этих 100 монет**, это подписано на экране.
* Избранное: из загруженного топа; монеты вне топа догружаются одним запросом `/coins/markets?ids=…`
  (до 12 монет, нужен метод `fetchCoinsByIds` в источнике).

Запросов при открытии экрана 2 (параллельно), при наличии избранного вне топа ещё 1. Автообновления нет:
данные обновляются потягиванием вниз или кнопкой «Повторить». Свежие данные (до 60 с) переиспользуются при возврате на экран.

## 7. Что нужно от других этапов

* Навигация к экранам рынка, избранного, портфеля, конвертера и уведомлений: только через ваши колбэки.
  Пока колбэк не передан, соответствующая кнопка неактивна.
* Список избранного (`favoriteIds`): берётся из вашего модуля избранного. Хранилище избранного в модуль не входит.
* Стоимость и динамика портфеля на главной не показываются: данных портфеля в модуле нет.
* Графики на главном экране не включены (спарклайны потребовали бы лишних запросов).
* Тёмная тема только одна. Цвета лежат в `theme.ts`, при желании замените их токенами вашей темы.

## 8. Что проверено

* Типы (`tsc --strict`) проверены для всех файлов модуля, но с упрощёнными заглушками типов `react` и `react-native`,
  а не с настоящими пакетами.
* Выполнены тесты чистой логики на Node: форматирование, выбор лидеров, привязка избранного, разбор ответов
  CoinGecko (пропуски дают `null`), обработка 429/5xx/404, сетевых ошибок, таймаута, неверного JSON и отмены запроса.
  Запросы в тестах шли через поддельный `fetch`, настоящий CoinGecko не вызывался.
* Не проверено: запуск в Expo, отрисовка на устройстве, работа хука `useDashboardData` в живом React,
  интеграция с остальным приложением.
