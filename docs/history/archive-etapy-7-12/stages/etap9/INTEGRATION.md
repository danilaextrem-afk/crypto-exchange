# VeltriX — Этап 9: «Мой портфель» (автономный модуль)

Модуль написан без доступа к исходникам этапов 1–8. Он не импортирует ничего из основного проекта, не содержит `App.tsx` и не трогает корневую навигацию. Все файлы новые; существующие файлы не изменялись.

## 1. Список файлов

| Файл | Назначение |
|---|---|
| `src/portfolio/PortfolioScreen.tsx` | Экран «Мой портфель» (default и именованный экспорт). Список, итоговая карточка, состояния загрузки/пусто/ошибка, удаление с подтверждением. |
| `src/portfolio/usePortfolio.ts` | Хук: загрузка/сохранение записей, добавление/правка/удаление, пакетная загрузка цен, метрики и итоги. |
| `src/portfolio/types.ts` | Типы (`PortfolioHolding`, `HoldingInput`, `CoinOption`, `PriceMap`, ...) и класс `CoinGeckoError`. |
| `src/portfolio/calculations.ts` | Чистые функции: разбор ввода, валидация формы, формулы актива и портфеля, форматирование. |
| `src/portfolio/priceService.ts` | CoinGecko: `fetchPrices` (пакетно, `/simple/price`), `searchCoins` (`/search`), `fetchTopCoins` (`/coins/markets`), `configureCoinGecko`. |
| `src/portfolio/storage.ts` | Хранение в AsyncStorage, ключ `veltrix.portfolio.v1`, проверка данных при чтении. |
| `src/portfolio/theme.ts` | Локальные токены тёмной темы. |
| `src/portfolio/components/AssetFormModal.tsx` | Форма добавления и редактирования с выбором монеты по CoinGecko ID. |
| `src/portfolio/components/AssetRow.tsx` | Карточка актива. |
| `src/portfolio/components/SummaryCard.tsx` | Карточка общей стоимости, вложений и результата. |
| `src/portfolio/components/CoinLogo.tsx` | Логотип монеты с запасной буквой. |
| `src/portfolio/index.ts` | Публичные экспорты модуля. |
| `src/portfolio/__tests__/portfolio.logic.test.ts` | Тесты логики (необязательный файл). |

## 2. Зависимости

Одна: `@react-native-async-storage/async-storage` — локальное хранение портфеля.

```
npx expo install @react-native-async-storage/async-storage
```

Если AsyncStorage в проекте уже стоит (например, для избранного), ставить ничего не нужно. Остальное — `react`, `react-native` и глобальные `fetch`/`AbortController`.

## 3. Что экспортируется

Из `src/portfolio/index.ts`:

- `PortfolioScreen` (также default из `PortfolioScreen.tsx`) и тип `PortfolioScreenProps`.
- `usePortfolio`, `calcHoldingMetrics`, `calcPortfolioSummary`, `parseDecimalInput`, `validateFormFields`, `formatMoney`, `formatSignedMoney`, `formatPercent`, `formatQuantity`.
- `fetchPrices`, `searchCoins`, `fetchTopCoins`, `configureCoinGecko`.
- `loadHoldings`, `saveHoldings`, `clearHoldings`, `PORTFOLIO_STORAGE_KEY`.
- `portfolioTheme` и все типы.

Свойства `PortfolioScreen`:

- `vsCurrency?: string` — валюта CoinGecko, по умолчанию `'usd'`.
- `onCoinPress?: (coinId: string) => void` — нажатие на актив; здесь откройте страницу монеты.
- `searchCoins?: (query: string) => Promise<CoinOption[]>` — свой источник списка монет.
- `showTitle?: boolean` — заголовок внутри экрана, по умолчанию `true`.

## 4. Подключение

Скопируйте папку `src/portfolio` в проект (при необходимости поправьте путь).

**React Navigation (стек):**

```tsx
import { PortfolioScreen } from './src/portfolio';

// 1) добавьте маршрут в тип параметров
type RootStackParamList = { /* ... */ Portfolio: undefined };

// 2) зарегистрируйте экран в существующем навигаторе
<Stack.Screen name="Portfolio" options={{ title: 'Мой портфель' }}>
  {({ navigation }) => (
    <PortfolioScreen
      showTitle={false}
      onCoinPress={(coinId) => navigation.navigate('CoinDetails', { id: coinId })}
    />
  )}
</Stack.Screen>

// 3) кнопка перехода из любого места
navigation.navigate('Portfolio');
```

Название маршрута страницы монеты (`CoinDetails`) и её параметры замените на свои.

**Вкладка:** тот же `Screen` внутри `Tab.Navigator`.

**Expo Router:** создайте `app/portfolio.tsx`:

```tsx
export { default } from '../src/portfolio/PortfolioScreen';
```

## 5. Что может потребовать адаптации при объединении

1. **Тема.** `src/portfolio/theme.ts` содержит собственные цвета. Подставьте значения вашей темы или замените импорты `portfolioTheme` на ваш хук темы.
2. **Идентификаторы монет.** Модуль использует CoinGecko ID (`bitcoin`, `ethereum`). Если в ваших типах монеты поле называется иначе, это важно только для `onCoinPress` и своего `searchCoins`.
3. **Клиент CoinGecko.** Если в проекте уже есть общий клиент с кэшем и ключом, замените тела `fetchPrices`, `searchCoins`, `fetchTopCoins` в `priceService.ts`, сохранив сигнатуры. Ключ API (необязательный) задаётся так: `configureCoinGecko({ apiKey: '...' })`; по умолчанию ключа нет.
4. **Список монет.** Чтобы выбирать из уже загруженного рынка, передайте `searchCoins` с локальной фильтрацией вашего списка и приведением к `CoinOption`.
5. **Хранилище.** Если для избранного используется другое хранилище (MMKV и т. п.), замените `storage.ts`, сохранив `loadHoldings`/`saveHoldings`.
6. **Безопасные зоны.** Экран не использует `SafeAreaView`. Под шапкой навигации это не нужно; при показе без шапки оберните экран в ваш контейнер.
7. **Тесты.** Файл `__tests__/portfolio.logic.test.ts` рассчитан на раннер `node:test` и сборку через `tsc`. Если в проекте Jest или строгий `tsc` по всей папке `src`, исключите файл (`"exclude": ["**/__tests__/**"]`) или удалите его.
8. **Валюта.** Для не-ISO валют CoinGecko (`btc`, `eth`) суммы выводятся с кодом валюты вместо символа.

## 6. Как считаются значения

- Текущая стоимость = количество × текущая цена.
- Вложения = количество × средняя цена покупки.
- Результат = текущая стоимость − вложения.
- Процент = результат / вложения × 100; при вложениях 0 процент не показывается.
- Итоги портфеля — суммы по активам. Если у части активов нет цены, они не входят в стоимость и результат, а карточка предупреждает об этом. «Вложено» считается по всем активам.

## 7. Что проверено, а что нет

Проверено запуском (Node 22, `tsc` со строгим режимом, подменённые `fetch` и AsyncStorage): 15 тестов логики проходят — разбор ввода, валидация, формулы, итоги, пустые и нулевые значения, пакетный запрос цен (один запрос на все ID, разбиение по 50), ошибки 429/500/сети, разбор поиска, сохранение и загрузка данных.

Не проверено: экран и компоненты (`.tsx`) не запускались на устройстве или в эмуляторе и не проходили `tsc` с типами `react-native`. Реальные запросы к CoinGecko не выполнялись (нет доступа к сети). Совместимость с вашими этапами 1–8 не проверялась.

Запуск тестов логики вручную: скомпилируйте `types.ts`, `calculations.ts`, `storage.ts`, `priceService.ts` и тест через `tsc` (CommonJS), подставьте простую заглушку модуля `@react-native-async-storage/async-storage` и выполните `node --test`.
